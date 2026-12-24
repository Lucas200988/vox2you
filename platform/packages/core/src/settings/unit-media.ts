import { randomUUID } from 'node:crypto'
import type { Db, Prisma } from '@vox/db'
import { seededUnit } from '../agent/pacing.js'
import { NotFoundError, ValidationError } from '../errors.js'
import { MAX_ATTACHMENT_BYTES, baseMimeType, fileExtension } from '../outbound/media.js'
import type { StorageProvider } from '../providers/storage.js'

/**
 * Real photos and videos of the unit, uploaded by the team. The agent sends one in the last
 * follow-up, in place of asking again whether the person is still interested. The list is kept in
 * `Unit.settings.media`; the files live in storage.
 */
export interface UnitMediaItem {
  id: string
  kind: 'image' | 'video'
  storageKey: string
  mimeType: string
  fileName: string
  sizeBytes: number
  /** What it shows, in the team's words: the agent writes the caption without seeing the file */
  description: string | null
  createdAt: string
  createdBy: string | null
}

export const MAX_UNIT_MEDIA = 12
export const MAX_UNIT_MEDIA_DESCRIPTION = 160

/** What WhatsApp shows as a photo or plays as a video on any phone */
const KINDS: Record<string, UnitMediaItem['kind']> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'video/mp4': 'video',
}

/** One line, no quotes or markup: it is read by the model beside its instructions */
function cleanDescription(text: string | null | undefined): string | null {
  const clean = (text ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["“”<>{}`]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, MAX_UNIT_MEDIA_DESCRIPTION)
  return clean || null
}

/** The library as stored in a unit's settings; anything malformed is left out. */
export function readUnitMedia(settings: unknown): UnitMediaItem[] {
  const list = (settings as { media?: unknown } | null)?.media
  if (!Array.isArray(list)) return []
  return list.flatMap((raw): UnitMediaItem[] => {
    const m = raw as Partial<Record<keyof UnitMediaItem, unknown>> | null
    if (!m || typeof m.id !== 'string' || typeof m.storageKey !== 'string') return []
    const mimeType = typeof m.mimeType === 'string' ? m.mimeType : ''
    const kind = KINDS[mimeType]
    if (!kind) return []
    return [
      {
        id: m.id,
        kind,
        storageKey: m.storageKey,
        mimeType,
        fileName:
          typeof m.fileName === 'string' && m.fileName
            ? m.fileName
            : `${kind === 'video' ? 'video' : 'foto'}.${fileExtension(null, mimeType)}`,
        sizeBytes: typeof m.sizeBytes === 'number' ? m.sizeBytes : 0,
        description: typeof m.description === 'string' ? cleanDescription(m.description) : null,
        createdAt: typeof m.createdAt === 'string' ? m.createdAt : new Date(0).toISOString(),
        createdBy: typeof m.createdBy === 'string' ? m.createdBy : null,
      },
    ]
  })
}

/**
 * The file to send to a lead: one it has not received yet, and not the same one for every lead.
 * Null when the library is empty or the lead has seen it all.
 */
export function pickUnitMedia(
  items: UnitMediaItem[],
  alreadySent: Iterable<string>,
  seed: string,
): UnitMediaItem | null {
  const sent = new Set(alreadySent)
  const fresh = items.filter((m) => !sent.has(m.id))
  if (!fresh.length) return null
  return fresh[Math.floor(seededUnit(`${seed}:media`) * fresh.length)] ?? null
}

export class UnitMediaService {
  constructor(
    private readonly db: Db,
    private readonly storage: StorageProvider,
  ) {}

  async list(tenantId: string, unitId: string): Promise<UnitMediaItem[]> {
    return readUnitMedia((await this.unit(tenantId, unitId)).settings)
  }

  async add(
    tenantId: string,
    unitId: string,
    input: {
      buffer: Buffer
      mimeType: string
      fileName?: string | null
      description?: string | null
      createdBy?: string | null
    },
  ): Promise<UnitMediaItem> {
    const mimeType = baseMimeType(input.mimeType)
    const kind = KINDS[mimeType]
    if (!kind)
      throw new ValidationError(
        'Envie uma foto (JPG ou PNG) ou um vídeo (MP4): são os formatos que o WhatsApp mostra direto na conversa',
      )
    if (!input.buffer.length) throw new ValidationError('Arquivo vazio')
    if (input.buffer.length > MAX_ATTACHMENT_BYTES)
      throw new ValidationError('Arquivo acima de 16 MB: o WhatsApp não aceita')
    const current = await this.list(tenantId, unitId)
    if (current.length >= MAX_UNIT_MEDIA)
      throw new ValidationError(
        `A unidade já tem ${MAX_UNIT_MEDIA} arquivos: remova um antes de enviar outro`,
      )

    const id = randomUUID()
    const extension = fileExtension(null, mimeType)
    const storageKey = `unit-media/${tenantId}/${unitId}/${id}.${extension}`
    await this.storage.put(storageKey, input.buffer, mimeType)
    const item: UnitMediaItem = {
      id,
      kind,
      storageKey,
      mimeType,
      fileName:
        (input.fileName ?? '')
          .replace(/[\\/\r\n"]+/g, ' ')
          .trim()
          .slice(0, 120) || `${kind === 'video' ? 'video' : 'foto'}.${extension}`,
      sizeBytes: input.buffer.length,
      description: cleanDescription(input.description),
      createdAt: new Date().toISOString(),
      createdBy: input.createdBy ?? null,
    }
    await this.change(tenantId, unitId, (items) => [...items, item])
    return item
  }

  async remove(tenantId: string, unitId: string, mediaId: string): Promise<void> {
    const item = (await this.list(tenantId, unitId)).find((m) => m.id === mediaId)
    if (!item) throw new NotFoundError('UnitMedia', mediaId)
    await this.change(tenantId, unitId, (items) => items.filter((m) => m.id !== mediaId))
    // messages already sent keep their own copy of the file; this one is only the library's
    await this.storage.delete(item.storageKey).catch(() => undefined)
  }

  async read(
    tenantId: string,
    unitId: string,
    mediaId: string,
  ): Promise<{ item: UnitMediaItem; buffer: Buffer }> {
    const item = (await this.list(tenantId, unitId)).find((m) => m.id === mediaId)
    if (!item) throw new NotFoundError('UnitMedia', mediaId)
    return { item, buffer: await this.storage.get(item.storageKey) }
  }

  private async unit(tenantId: string, unitId: string) {
    const unit = await this.db.unit.findFirst({
      where: { id: unitId, tenantId },
      select: { id: true, settings: true },
    })
    if (!unit) throw new NotFoundError('Unit', unitId)
    return unit
  }

  /** Re-reads the settings inside the transaction: other keys of the JSON are kept as they are. */
  private async change(
    tenantId: string,
    unitId: string,
    apply: (items: UnitMediaItem[]) => UnitMediaItem[],
  ) {
    await this.db.$transaction(async (tx) => {
      const unit = await tx.unit.findFirst({
        where: { id: unitId, tenantId },
        select: { settings: true },
      })
      if (!unit) throw new NotFoundError('Unit', unitId)
      const settings =
        unit.settings && typeof unit.settings === 'object' && !Array.isArray(unit.settings)
          ? (unit.settings as Record<string, unknown>)
          : {}
      const media = apply(readUnitMedia(settings))
      await tx.unit.update({
        where: { id: unitId },
        data: { settings: { ...settings, media } as unknown as Prisma.InputJsonValue },
      })
    })
  }
}
