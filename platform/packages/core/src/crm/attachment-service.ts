import type { Db } from '@vox/db'
import { AppError, NotFoundError } from '../errors.js'
import { baseMimeType, fileExtension } from '../outbound/media.js'
import type { Providers } from '../providers/index.js'
import { assertUnitAccess, type TenantContext } from '../tenant/context.js'

export interface AttachmentFile {
  id: string
  kind: string
  buffer: Buffer
  mimeType: string
  fileName: string | null
}

const unavailable = () =>
  new AppError('Este arquivo não está mais disponível', 404, 'attachment_unavailable')

/** The files behind a conversation's messages: photos, audios, videos and documents. */
export class AttachmentService {
  constructor(
    private readonly db: Db,
    private readonly providers: Providers,
  ) {}

  /**
   * Reads the file of an attachment. Media that was never copied to our storage (a document sent
   * with a caption, a photo sent from the phone…) is fetched from the channel on first use and kept.
   */
  async read(ctx: TenantContext, attachmentId: string): Promise<AttachmentFile> {
    const att = await this.db.attachment.findFirst({
      where: { id: attachmentId, tenantId: ctx.tenantId },
      include: {
        message: {
          select: {
            conversation: {
              select: {
                unitId: true,
                channel: { select: { provider: true, externalId: true, config: true } },
              },
            },
          },
        },
      },
    })
    if (!att) throw new NotFoundError('Attachment', attachmentId)
    const { unitId, channel } = att.message.conversation
    assertUnitAccess(ctx, unitId)
    const file = (buffer: Buffer, mimeType: string | null): AttachmentFile => ({
      id: att.id,
      kind: att.kind,
      buffer,
      mimeType: baseMimeType(mimeType),
      fileName: att.fileName,
    })

    if (att.storageKey) {
      const stored = await this.providers.storage.get(att.storageKey).catch(() => null)
      if (stored) return file(stored, att.mimeType)
    }
    if (!att.providerMediaId) throw unavailable()

    const messaging = this.providers.messagingFor
      ? this.providers.messagingFor(channel)
      : this.providers.messaging
    const media = await messaging.downloadMedia(att.providerMediaId).catch(() => null)
    if (!media) throw unavailable()
    const mimeType = baseMimeType(media.mimeType)
    const key = `media/${ctx.tenantId}/${att.id}.${fileExtension(null, mimeType)}`
    await this.providers.storage
      .put(key, media.buffer, mimeType)
      .then(() =>
        this.db.attachment.update({
          where: { id: att.id },
          data: { storageKey: key, mimeType, sizeBytes: media.buffer.length },
        }),
      )
      // the file is in hand: failing to keep a copy must not stop it from being shown
      .catch(() => undefined)
    return file(media.buffer, mimeType)
  }
}
