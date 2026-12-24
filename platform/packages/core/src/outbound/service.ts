import { randomUUID } from 'node:crypto'
import type { Db } from '@vox/db'
import { ConversationService } from '../crm/conversation-service.js'
import { NotFoundError, PolicyError } from '../errors.js'
import type { MessagingProvider, Providers, SendResult } from '../providers/index.js'
import type { TenantContext } from '../tenant/context.js'
import { isSessionWindowOpen } from '../window/policy.js'
import { PromptRegistry } from '../prompts/registry.js'
import type { RealtimePublisher } from '../jobs/types.js'
import { MAX_ATTACHMENT_BYTES, MAX_CAPTION_CHARS, attachmentFileName, baseMimeType, fileExtension, outboundMediaKind } from './media.js'

export interface HumanSendInput {
  text?: string
  templateName?: string
  templateLanguage?: string
  templateVariables?: string[]
  /** A message of this conversation to answer: the customer sees it quoted above the text */
  replyToMessageId?: string
  /** How long "digitando…" shows before the text, where the channel has it */
  typingMs?: number
}

export interface HumanMediaInput {
  buffer: Buffer
  mimeType: string
  fileName?: string
  /** Text under a photo, video or document (an audio has none) */
  caption?: string
  /** Recorded in the CRM: goes out as a voice note, not as an audio file */
  voice?: boolean
  durationSec?: number
  /** Kept on the message (for example which photo of the unit's library this was) */
  payload?: Record<string, unknown>
}

type OpenConversation = Awaited<ReturnType<ConversationService['get']>>

/**
 * Outbound messages authored by humans/automations. Enforces the WhatsApp session window:
 * free text only inside 24h; otherwise an approved template is required.
 */
export class OutboundService {
  private readonly conversations: ConversationService
  constructor(
    private readonly db: Db,
    private readonly providers: Providers,
    private readonly realtime?: RealtimePublisher,
  ) {
    this.conversations = new ConversationService(db)
  }

  async send(ctx: TenantContext, conversationId: string, input: HumanSendInput, authorType: 'user' | 'system' | 'agent' = 'user') {
    const conversation = await this.conversations.get(ctx, conversationId)
    const windowOpen = isSessionWindowOpen(conversation.channel.kind, conversation.lastInboundAt)
    const isTemplate = !!input.templateName
    if (!windowOpen && !isTemplate) throw new PolicyError('Janela de 24h fechada: envie um template aprovado', 'session_window_closed')
    if (!isTemplate && !input.text?.trim()) throw new PolicyError('Texto vazio', 'empty_message')

    let templateBody: string | null = null
    if (isTemplate) {
      const tpl = await this.db.messageTemplate.findFirst({ where: { tenantId: ctx.tenantId, name: input.templateName!, ...(input.templateLanguage ? { language: input.templateLanguage } : {}) } })
      if (!tpl) throw new NotFoundError('MessageTemplate', input.templateName)
      if (tpl.status !== 'approved') throw new PolicyError(`Template "${tpl.name}" não está aprovado (${tpl.status})`, 'template_not_approved')
      templateBody = tpl.body ? PromptRegistry.render(tpl.body.replace(/\{\{(\d+)\}\}/g, (_, n: string) => `{{v${n}}}`), Object.fromEntries((input.templateVariables ?? []).map((v, i) => [`v${i + 1}`, v]))) : `[template ${tpl.name}]`
      input.templateLanguage = tpl.language
    }

    // only a message of this same conversation can be quoted, and only one the channel knows
    const quoted = !isTemplate && input.replyToMessageId ? await this.db.message.findFirst({ where: { id: input.replyToMessageId, conversationId, providerMessageId: { not: null } }, select: { id: true, providerMessageId: true, text: true } }) : null

    const { message } = await this.db.$transaction((tx) => this.conversations.appendMessage(tx, ctx, conversationId, { direction: 'outbound', type: isTemplate ? 'template' : 'text', authorType, authorUserId: authorType === 'user' ? ctx.userId : undefined, text: isTemplate ? templateBody : input.text!.trim(), templateName: input.templateName ?? null, replyToMessageId: quoted?.id ?? null, status: 'queued' }))
    await this.realtime?.publish({ type: 'message.new', tenantId: ctx.tenantId, unitId: conversation.unitId, conversationId, leadId: conversation.leadId ?? undefined, payload: { messageId: message.id, direction: 'outbound', preview: message.text }, at: new Date().toISOString() })

    return this.deliver(ctx, conversation, message.id, (messaging, to) =>
      isTemplate
        ? messaging.sendTemplate({ to, templateName: input.templateName!, language: input.templateLanguage ?? 'pt_BR', bodyVariables: input.templateVariables })
        : messaging.sendText({ to, text: input.text!.trim(), ...(quoted?.providerMessageId ? { replyToProviderMessageId: quoted.providerMessageId, ...(quoted.text ? { replyToText: quoted.text } : {}) } : {}), ...(input.typingMs ? { typingMs: input.typingMs } : {}) }),
    )
  }

  /**
   * A file (photo, video, audio, document) or a voice note recorded in the CRM. Free-form like a
   * text, so only inside the 24h window. The file is kept in storage: the CRM shows what was sent.
   */
  async sendMedia(ctx: TenantContext, conversationId: string, input: HumanMediaInput, authorType: 'user' | 'system' | 'agent' = 'user') {
    const conversation = await this.conversations.get(ctx, conversationId)
    if (!isSessionWindowOpen(conversation.channel.kind, conversation.lastInboundAt)) throw new PolicyError('Janela de 24h fechada: envie um template aprovado', 'session_window_closed')
    if (!input.buffer.length) throw new PolicyError('Arquivo vazio', 'empty_file')
    if (input.buffer.length > MAX_ATTACHMENT_BYTES) throw new PolicyError('Arquivo acima de 16 MB: o WhatsApp não aceita', 'file_too_large')
    const mimeType = baseMimeType(input.mimeType)
    const voice = input.voice === true
    if (voice && !mimeType.startsWith('audio/')) throw new PolicyError('A gravação precisa ser um áudio', 'invalid_voice_note')
    const kind = voice ? 'audio' : outboundMediaKind(mimeType)
    const caption = kind === 'audio' ? undefined : input.caption?.trim() || undefined
    if (caption && caption.length > MAX_CAPTION_CHARS) throw new PolicyError(`Legenda acima de ${MAX_CAPTION_CHARS} caracteres: envie o texto em uma mensagem separada`, 'caption_too_long')
    const fileName = attachmentFileName(input.fileName, kind, mimeType)
    const buffer = input.buffer
    const durationSec = input.durationSec && Number.isFinite(input.durationSec) && input.durationSec > 0 ? input.durationSec : undefined

    const storageKey = `media/${ctx.tenantId}/${randomUUID()}.${fileExtension(fileName, mimeType)}`
    await this.providers.storage.put(storageKey, buffer, mimeType)
    const { message } = await this.db.$transaction((tx) => this.conversations.appendMessage(tx, ctx, conversationId, { direction: 'outbound', type: kind, authorType, authorUserId: authorType === 'user' ? ctx.userId : undefined, text: caption ?? null, status: 'queued', payload: { ...(input.payload ?? {}), ...(voice ? { voice: true } : {}) }, attachments: [{ kind, storageKey, mimeType, sizeBytes: buffer.length, fileName: voice ? undefined : fileName, caption, durationSec }] }))
    await this.realtime?.publish({ type: 'message.new', tenantId: ctx.tenantId, unitId: conversation.unitId, conversationId, leadId: conversation.leadId ?? undefined, payload: { messageId: message.id, direction: 'outbound', preview: message.text }, at: new Date().toISOString() })

    const sent = await this.deliver(ctx, conversation, message.id, (messaging, to) =>
      voice && messaging.sendVoice
        ? messaging.sendVoice({ to, audio: buffer, mimeType, durationSec })
        : messaging.sendMedia({ to, kind, data: buffer, mimeType, fileName, caption }),
    )
    if (voice) void this.transcribeVoice(message.id, buffer, mimeType)
    return sent
  }

  /** Sends through the conversation's own channel and records the outcome on the message. */
  private async deliver(ctx: TenantContext, conversation: OpenConversation, messageId: string, send: (messaging: MessagingProvider, to: string) => Promise<SendResult>) {
    const identity = await this.db.contactIdentity.findFirst({ where: { contactId: conversation.contactId, channel: conversation.channel.kind } })
    const to = identity?.externalId ?? (conversation.contact.phone ?? '').replace(/^\+/, '')
    const messaging = this.providers.messagingFor ? this.providers.messagingFor({ provider: conversation.channel.provider, externalId: conversation.channel.externalId, config: conversation.channel.config }) : this.providers.messaging
    const publish = (status: 'sent' | 'failed') => this.realtime?.publish({ type: 'message.status', tenantId: ctx.tenantId, unitId: conversation.unitId, conversationId: conversation.id, payload: { messageId, status }, at: new Date().toISOString() })
    try {
      const sent = await send(messaging, to)
      const updated = await this.db.message.update({ where: { id: messageId }, data: { status: 'sent', sentAt: new Date(), providerMessageId: sent.providerMessageId } })
      await publish('sent')
      return updated
    } catch (err) {
      const failed = await this.db.message.update({ where: { id: messageId }, data: { status: 'failed', errorTitle: (err as Error).message } })
      await publish('failed')
      throw Object.assign(err as Error, { messageId: failed.id })
    }
  }

  /**
   * What the consultant said in a voice note, so the agent can follow the conversation when it is
   * handed back. Best effort: the note has already been delivered.
   */
  private async transcribeVoice(messageId: string, buffer: Buffer, mimeType: string) {
    try {
      const result = await this.providers.stt.transcribe({ buffer, mimeType, languageHint: 'pt-BR', fileName: `voz.${fileExtension(null, mimeType)}` })
      const transcript = result.text.trim()
      if (transcript) await this.db.message.update({ where: { id: messageId }, data: { transcript, transcriptLanguage: result.language ?? null } })
    } catch {
      // only the transcript is missing
    }
  }
}
